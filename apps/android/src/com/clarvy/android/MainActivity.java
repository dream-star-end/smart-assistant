package com.clarvy.android;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Insets;
import android.graphics.PorterDuff;
import android.graphics.Typeface;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsAnimation;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.clarvy.android.model.HumanCopy;
import com.clarvy.android.model.Models;
import com.clarvy.android.model.TurnPresentation;
import com.clarvy.android.net.AuthImageLoader;
import com.clarvy.android.net.ChatStreamController;
import com.clarvy.android.net.ClarvyApiClient;
import com.clarvy.android.net.ClarvyWebSocket;
import com.clarvy.android.notify.LocalNotifier;
import com.clarvy.android.storage.ClarvyShareProvider;
import com.clarvy.android.storage.ClarvyStore;
import com.clarvy.android.ui.ChatScreen;
import com.clarvy.android.ui.DrawerController;
import com.clarvy.android.ui.LoginView;
import com.clarvy.android.ui.SettingsScreen;
import com.clarvy.android.ui.TasksScreen;
import com.clarvy.android.ui.ThemePalette;
import com.clarvy.android.ui.WorkbenchScreen;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;

/**
 * Top-level single-Activity orchestrator for Clarvy (从简) Android app.
 * Architecture: Single Chat Main Canvas (PAGE_CHAT) + Left Slide-out Drawer
 * + 3 Fullscreen Secondary Pages (PAGE_REMINDERS / PAGE_EXPLORE / PAGE_SETTINGS).
 * Zero bottom 4-Tab bar, zero double top bars, zero engineering menus.
 */
public class MainActivity extends Activity {

    private static final int REQ_PICK_FILE = 1001;
    private static final int REQ_WEBVIEW_FILE_CHOOSER = 1002;
    private static final int REQ_PICK_IMAGE = 1003;
    private static final int REQ_TAKE_PHOTO = 1004;
    private static final int REQ_POST_NOTIFICATIONS = 1005;
    private static final long OAUTH_PENDING_TTL_MS = 15L * 60L * 1000L;
    private static final int MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MiB mobile safety cap
    private static final int SESSION_PAGE_SIZE = 60;

    private static final int PAGE_CHAT = 0;
    private static final int PAGE_REMINDERS = 1;
    private static final int PAGE_EXPLORE = 2;
    private static final int PAGE_SETTINGS = 3;

    private static final String STATE_ACTIVE_SESSION_ID = "clarvy_state_active_session_id";
    private static final String STATE_ACTIVE_PAGE = "clarvy_state_active_page";
    private static final String STATE_PENDING_CAMERA_PATH = "clarvy_state_pending_camera_path";

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService uploadExecutor = Executors.newSingleThreadExecutor(new ThreadFactory() {
        @Override
        public Thread newThread(Runnable r) {
            Thread t = new Thread(r, "clarvy-upload-seq");
            t.setDaemon(true);
            return t;
        }
    });

    private ClarvyStore store;
    private ClarvyApiClient api;
    private AuthImageLoader authImageLoader;
    private ChatStreamController stream;
    private ThemePalette palette;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private volatile Network lastDefaultNetwork;
    private volatile boolean networkCallbackPrimed = false;
    private ValueCallback<Uri[]> pendingWebFileCallback;

    private FrameLayout rootContainer;
    private LoginView loginView;

    // Main Workspace Shell (EdgeSwipeFrameLayout for 24dp left-edge drawer gesture on PAGE_CHAT)
    private EdgeSwipeFrameLayout workspaceRoot;
    private LinearLayout workspaceColumn;

    // 52dp Minimalist PAGE_CHAT Top Bar (+ status bar inset) — strictly 3 elements
    private LinearLayout topBar;
    private View topBarDivider;
    private FrameLayout menuBtn;
    private ImageView menuIcon;
    private View menuRunningDot;
    private LinearLayout titleCluster;
    private TextView topTitleView;
    private TextView topModelLabelView;
    private FrameLayout newChatBtn;
    private ImageView newChatIcon;

    // Warm Pending Approval Banner directly below PAGE_CHAT top bar (visible only when pendingCount > 0)
    private LinearLayout pendingBanner;
    private View pendingBannerDot;
    private TextView pendingBannerText;
    private LinearLayout offlineBanner;
    private View offlineBannerDot;
    private TextView offlineBannerText;
    private static final long OFFLINE_BANNER_DEBOUNCE_MS = 2000L;
    private boolean showOfflineBanner = false;
    private boolean offlineBannerTimerPending = false;
    private final Runnable showOfflineBannerRunnable = new Runnable() {
        @Override
        public void run() {
            offlineBannerTimerPending = false;
            ChatStreamController.ConnectionState live = stream != null
                    ? stream.getState()
                    : ChatStreamController.ConnectionState.DISCONNECTED;
            if (live == ChatStreamController.ConnectionState.DISCONNECTED
                    || live == ChatStreamController.ConnectionState.RECONNECTING) {
                showOfflineBanner = true;
                updateOfflineBannerVisibility();
            }
        }
    };

    // Content Screens (PAGE_CHAT + 3 Fullscreen Secondary Pages)
    private FrameLayout contentContainer;
    private ChatScreen chatScreen;
    private TasksScreen tasksScreen;
    private WorkbenchScreen workbenchScreen;
    private SettingsScreen settingsScreen;

    // Left Slide-out Drawer
    private DrawerController drawer;

    // Edge-to-Edge & IME Insets state
    private int lastTopInset = 0;
    private int lastNavBottomInset = 0;
    private int lastImeBottomInset = 0;
    private int cachedBaselineNavBottom = 0;
    private boolean keyboardVisible = false;

    // Back-press & streaming persistence state
    private long lastBackPressMs = 0L;
    private long lastDeltaCacheScheduleMs = 0L;

    // App State
    private int activePage = PAGE_CHAT;
    private int pendingApprovalCount = 0;
    private String activeSessionId = "";
    private long sessionLoadSeq = 0L;
    private long sessionSearchSeq = 0L;
    private long sessionsNextCursor = 0L;
    private boolean sessionsHasMore = false;
    private boolean sessionsLoadingMore = false;
    private final List<Models.SessionMeta> sessions = new ArrayList<Models.SessionMeta>();
    private final List<Models.ChatProject> projects = new ArrayList<Models.ChatProject>();
    private final List<Models.ModelInfo> models = new ArrayList<Models.ModelInfo>();
    private final Set<String> knownServerSessionIds = new HashSet<String>();
    private final Set<String> streamingSessionIds = new HashSet<String>();
    private boolean workbenchInitialized = false;
    private boolean isAppInForeground = false;
    private boolean notificationPermissionRequested = false;
    private File pendingCameraFile = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        store = new ClarvyStore(this);
        ThemePalette.setHapticEnabled(store.isHapticEnabled());
        api = new ClarvyApiClient(store);
        authImageLoader = new AuthImageLoader(this, api);
        stream = new ChatStreamController(api);
        palette = ThemePalette.resolve(this, store.getThemeMode());
        ThemePalette.applySystemBars(this, palette);

        registerNetworkCallbackSafe();

        api.setAuthExpiredListener(new ClarvyApiClient.AuthExpiredListener() {
            @Override
            public void onAuthExpired(final String reason) {
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        String msg = (reason != null && !reason.trim().isEmpty())
                                ? HumanCopy.friendlyError(401, "AUTH_EXPIRED", reason)
                                : "登录状态已过期，请重新登录";
                        Toast.makeText(MainActivity.this, msg, Toast.LENGTH_LONG).show();
                        handleLoggedOut();
                    }
                });
            }
        });

        setupStreamListener();

        rootContainer = new FrameLayout(this);
        rootContainer.setBackgroundColor(palette.bg);
        setContentView(rootContainer);
        installWindowInsetsController();

        int restoredPage = PAGE_CHAT;
        if (savedInstanceState != null) {
            String savedSid = savedInstanceState.getString(STATE_ACTIVE_SESSION_ID, "");
            if (savedSid != null && !savedSid.trim().isEmpty()) {
                activeSessionId = savedSid.trim();
            }
            restoredPage = savedInstanceState.getInt(STATE_ACTIVE_PAGE, PAGE_CHAT);
            String savedCamPath = savedInstanceState.getString(STATE_PENDING_CAMERA_PATH, "");
            if (savedCamPath != null && !savedCamPath.trim().isEmpty()) {
                pendingCameraFile = new File(savedCamPath);
            }
        }

        if (store.hasSession()) {
            showMainWorkspace();
            if (restoredPage != PAGE_CHAT && restoredPage >= PAGE_CHAT && restoredPage <= PAGE_SETTINGS) {
                navigateToPage(restoredPage);
            }
        } else {
            showLoginView();
        }
        LocalNotifier.ensureChannels(this);
        pruneStaleSharedMediaAsync();
        handleIncomingIntent(getIntent());
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (outState != null) {
            if (activeSessionId != null && !activeSessionId.isEmpty()) {
                outState.putString(STATE_ACTIVE_SESSION_ID, activeSessionId);
            }
            outState.putInt(STATE_ACTIVE_PAGE, activePage);
            if (pendingCameraFile != null) {
                outState.putString(STATE_PENDING_CAMERA_PATH, pendingCameraFile.getAbsolutePath());
            }
        }
    }

    private void pruneStaleSharedMediaAsync() {
        final Context appCtx = getApplicationContext();
        uploadExecutor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    File cacheDir = appCtx.getCacheDir();
                    if (cacheDir == null) return;
                    File sharedDir = new File(cacheDir, "shared_media");
                    if (!sharedDir.isDirectory()) return;
                    File[] files = sharedDir.listFiles();
                    if (files == null) return;
                    long cutoff = System.currentTimeMillis() - (24L * 60L * 60L * 1000L);
                    String activeCamPath = pendingCameraFile != null ? pendingCameraFile.getAbsolutePath() : "";
                    for (int i = 0; i < files.length; i++) {
                        File f = files[i];
                        if (f != null && f.isFile() && f.lastModified() < cutoff
                                && !f.getAbsolutePath().equals(activeCamPath)) {
                            f.delete();
                        }
                    }
                } catch (Exception ignored) {
                }
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent);
    }

    @Override
    protected void onStart() {
        super.onStart();
        if (drawer != null) {
            drawer.setAnimationsPaused(false);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        isAppInForeground = true;
        if (activeSessionId != null && !activeSessionId.isEmpty()) {
            LocalNotifier.cancelForSession(this, activeSessionId);
        }
        if (stream != null && store != null && store.hasSession()) {
            stream.onAppForeground();
        }
        if (workbenchScreen != null) {
            workbenchScreen.onHostResume();
        }
    }

    @Override
    protected void onPause() {
        isAppInForeground = false;
        if (workbenchScreen != null) {
            workbenchScreen.onHostPause();
        }
        super.onPause();
    }

    private void requestNotificationsPermissionIfNeeded() {
        if (notificationPermissionRequested || Build.VERSION.SDK_INT < 33) {
            return;
        }
        notificationPermissionRequested = true;
        try {
            if (checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                    != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[] { "android.permission.POST_NOTIFICATIONS" }, REQ_POST_NOTIFICATIONS);
            }
        } catch (Exception ignored) {
        }
    }

    private void handleIncomingIntent(Intent intent) {
        if (intent == null) {
            return;
        }
        // 1. Handle local notification tap -> jump directly to target session or reminders
        if (intent.getBooleanExtra(LocalNotifier.EXTRA_OPEN_REMINDERS, false)) {
            intent.removeExtra(LocalNotifier.EXTRA_OPEN_REMINDERS);
            if (store != null && store.hasSession()) {
                openRemindersPage(0);
            }
            return;
        }
        String notifySid = intent.getStringExtra(LocalNotifier.EXTRA_SESSION_ID);
        if (notifySid != null && !notifySid.trim().isEmpty()) {
            intent.removeExtra(LocalNotifier.EXTRA_SESSION_ID);
            if (store != null && store.hasSession()) {
                navigateToPage(PAGE_CHAT);
                selectSessionById(notifySid.trim(), true);
                LocalNotifier.cancelForSession(this, notifySid.trim());
            }
            return;
        }

        // 2. Handle openclaude://auth/callback OAuth2 PKCE deep link
        Uri data = intent.getData();
        if (data == null) {
            return;
        }
        if (!"openclaude".equalsIgnoreCase(data.getScheme())
                || !"auth".equalsIgnoreCase(data.getHost())
                || !"/callback".equals(data.getPath())) {
            return;
        }
        // Clear URI data so configuration changes never replay one-time codes
        intent.setData(null);

        String errParam = data.getQueryParameter("error");
        String codeParam = data.getQueryParameter("code");
        String stateParam = data.getQueryParameter("state");
        String profileHint = data.getQueryParameter("profile_hint");

        String savedState = store.getPendingOAuthState();
        String savedVerifier = store.getPendingOAuthVerifier();
        String savedOrigin = store.getPendingOAuthOrigin();
        long savedTs = store.getPendingOAuthTs();
        store.clearPendingOAuth();

        if (savedState == null || savedState.isEmpty()
                || savedVerifier == null || savedVerifier.isEmpty()
                || stateParam == null || !savedState.equals(stateParam)
                || (savedTs > 0L && System.currentTimeMillis() - savedTs > OAUTH_PENDING_TTL_MS)) {
            String msg = "登录授权已过期或校验失败，请重新发起网页安全登录";
            if (loginView != null) {
                loginView.showExternalError(msg);
            } else {
                Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
            }
            return;
        }

        if (errParam != null && !errParam.trim().isEmpty()) {
            String msg = "access_denied".equalsIgnoreCase(errParam.trim())
                    ? "已取消网页安全登录"
                    : HumanCopy.friendlyError(401, errParam.trim(), "");
            if (loginView != null) {
                loginView.showExternalError(msg);
            } else {
                Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
            }
            return;
        }

        if (codeParam == null || codeParam.trim().length() < 8) {
            String msg = "未收到有效登录授权码，请重试";
            if (loginView != null) {
                loginView.showExternalError(msg);
            } else {
                Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
            }
            return;
        }

        String targetOrigin = (savedOrigin != null && !savedOrigin.trim().isEmpty())
                ? savedOrigin.trim()
                : ((profileHint != null && !profileHint.trim().isEmpty()) ? profileHint.trim() : store.getBaseUrl());
        if (loginView != null) {
            loginView.setOAuthExchanging(true, "正在完成安全登录…");
        }
        api.exchangeOAuthCode(targetOrigin, codeParam.trim(), savedVerifier,
                ClarvyApiClient.NATIVE_AUTH_REDIRECT_URI,
                new ClarvyApiClient.Callback<Models.UserProfile>() {
                    @Override
                    public void onSuccess(Models.UserProfile user) {
                        if (loginView != null) {
                            loginView.setOAuthExchanging(false, "");
                        }
                        Toast.makeText(MainActivity.this, "登录成功", Toast.LENGTH_SHORT).show();
                        showMainWorkspace();
                    }

                    @Override
                    public void onError(int statusCode, String code, String message) {
                        if (loginView != null) {
                            loginView.setOAuthExchanging(false, "");
                            loginView.showExternalError(HumanCopy.friendlyError(statusCode, code, message));
                        } else {
                            Toast.makeText(MainActivity.this,
                                    HumanCopy.friendlyError(statusCode, code, message),
                                    Toast.LENGTH_LONG).show();
                        }
                    }
                });
    }

    private void registerNetworkCallbackSafe() {
        if (Build.VERSION.SDK_INT < 24) {
            return;
        }
        try {
            connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivityManager == null) {
                return;
            }
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(final Network network) {
                    Network prev = lastDefaultNetwork;
                    lastDefaultNetwork = network;
                    if (!networkCallbackPrimed) {
                        networkCallbackPrimed = true;
                        return;
                    }
                    if (prev != null && prev.equals(network)) {
                        return;
                    }
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (!isFinishing() && !isDestroyed() && stream != null && store != null && store.hasSession()) {
                                stream.onNetworkAvailable();
                            }
                        }
                    });
                }

                @Override
                public void onLost(Network network) {
                    networkCallbackPrimed = true;
                    if (network != null && network.equals(lastDefaultNetwork)) {
                        lastDefaultNetwork = null;
                    }
                }
            };
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception ignored) {
            networkCallback = null;
        }
    }

    private void unregisterNetworkCallbackSafe() {
        if (connectivityManager != null && networkCallback != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
            networkCallback = null;
        }
    }

    @SuppressWarnings("deprecation")
    private void installWindowInsetsController() {
        rootContainer.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                int top;
                int navBottom;
                int imeBottom;
                if (Build.VERSION.SDK_INT >= 30) {
                    int[] vals = Api30InsetsHelper.extractInsets(insets);
                    top = vals[0];
                    navBottom = vals[1];
                    imeBottom = vals[2];
                } else {
                    top = insets.getSystemWindowInsetTop();
                    int sysBottom = insets.getSystemWindowInsetBottom();
                    int imeThreshold = ThemePalette.dp(MainActivity.this, 100);
                    if (sysBottom > imeThreshold) {
                        imeBottom = sysBottom;
                        navBottom = cachedBaselineNavBottom;
                    } else {
                        navBottom = sysBottom;
                        cachedBaselineNavBottom = sysBottom;
                        imeBottom = 0;
                    }
                }
                applyWindowInsetsToCurrentUi(top, navBottom, imeBottom);
                if (Build.VERSION.SDK_INT >= 30) {
                    return Api30InsetsHelper.consumed();
                }
                return insets.consumeSystemWindowInsets();
            }
        });

        if (Build.VERSION.SDK_INT >= 30) {
            Api30InsetsHelper.installImeAnimationCallback(rootContainer, new ImeProgressCallback() {
                @Override
                public void onImeProgress(int top, int navBottom, int imeBottom) {
                    applyWindowInsetsToCurrentUi(top, navBottom, imeBottom);
                }
            });
        }
    }

    private void applyWindowInsetsToCurrentUi(int top, int navBottom, int imeBottom) {
        lastTopInset = Math.max(0, top);
        lastNavBottomInset = Math.max(0, navBottom);
        lastImeBottomInset = Math.max(0, imeBottom);
        keyboardVisible = lastImeBottomInset > lastNavBottomInset;

        if (loginView != null) {
            loginView.applyWindowInsets(lastTopInset, Math.max(lastNavBottomInset, lastImeBottomInset));
        }

        if (workspaceRoot == null || workspaceColumn == null) {
            return;
        }

        // Top bar seamlessly extends into status bar (shown only on PAGE_CHAT)
        if (topBar != null) {
            int dp6 = ThemePalette.dp(this, 6);
            int targetH = ThemePalette.dp(this, 52) + lastTopInset;
            ViewGroup.LayoutParams lp = topBar.getLayoutParams();
            if (lp != null && lp.height != targetH) {
                lp.height = targetH;
                topBar.setLayoutParams(lp);
            }
            topBar.setPadding(dp6, lastTopInset, dp6, 0);
        }

        // IME pushes workspaceColumn up smoothly; gesture bar clearance applied by each screen when IME is closed
        int targetImePad = keyboardVisible ? lastImeBottomInset : 0;
        if (workspaceColumn.getPaddingBottom() != targetImePad) {
            workspaceColumn.setPadding(0, 0, 0, targetImePad);
        }

        int screenBottomInset = keyboardVisible ? 0 : lastNavBottomInset;
        if (drawer != null) {
            drawer.applyWindowInsets(lastTopInset, lastNavBottomInset);
        }
        if (chatScreen != null) {
            chatScreen.setTopInset(lastTopInset);
            chatScreen.setBottomNavInset(screenBottomInset);
        }
        if (tasksScreen != null) {
            tasksScreen.applyWindowInsets(lastTopInset, screenBottomInset);
        }
        if (workbenchScreen != null) {
            workbenchScreen.applyWindowInsets(lastTopInset, screenBottomInset);
        }
        if (settingsScreen != null) {
            settingsScreen.applyWindowInsets(lastTopInset, screenBottomInset);
        }
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        if ("system".equals(store.getThemeMode())) {
            applyCurrentTheme();
        }
        if (drawer != null) {
            drawer.onViewportChanged();
        }
        if (chatScreen != null) {
            chatScreen.onViewportChanged();
        }
    }

    private void showLoginView() {
        rootContainer.removeAllViews();
        teardownWorkspaceViews();
        loginView = new LoginView(this, api, store, palette, new LoginView.Host() {
            @Override
            public void onLoginSuccess(Models.UserProfile user) {
                if (user != null) {
                    store.saveUser(user);
                }
                showMainWorkspace();
            }
        });
        rootContainer.addView(loginView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        applyWindowInsetsToCurrentUi(lastTopInset, lastNavBottomInset, lastImeBottomInset);
        rootContainer.requestApplyInsets();
    }

    private void showMainWorkspace() {
        rootContainer.removeAllViews();
        loginView = null;
        workbenchInitialized = false;
        buildWorkspaceUi();
        applyCurrentTheme();
        applyWindowInsetsToCurrentUi(lastTopInset, lastNavBottomInset, lastImeBottomInset);
        rootContainer.requestApplyInsets();

        // Hydrate from local cache first for zero-latency launch
        Models.UserProfile cachedUser = store.getUser();
        if (cachedUser != null) {
            drawer.setUser(cachedUser);
        }
        List<Models.SessionMeta> cachedSessions = store.getCachedSessions();
        sessions.clear();
        knownServerSessionIds.clear();
        if (cachedSessions != null) {
            sessions.addAll(cachedSessions);
            for (int i = 0; i < cachedSessions.size(); i++) {
                if (cachedSessions.get(i).id != null) {
                    knownServerSessionIds.add(cachedSessions.get(i).id);
                }
            }
        }
        drawer.setData(sessions, projects, activeSessionId);

        String savedSession = store.getActiveSessionId();
        if (savedSession != null && !savedSession.trim().isEmpty()) {
            selectSessionById(savedSession.trim(), false);
        } else if (!sessions.isEmpty()) {
            selectSession(sessions.get(0), false);
        } else {
            startFreshLocalSession();
        }

        navigateToPage(PAGE_CHAT);
        stream.connect();
        bootstrapRemoteData();
    }

    /**
     * Workspace root container with 24dp left-edge horizontal swipe detection
     * that drives DrawerController follow-finger opening on PAGE_CHAT.
     */
    private final class EdgeSwipeFrameLayout extends FrameLayout {
        private final int edgeWidthPx;
        private final int touchSlop;
        private float downX;
        private float downY;
        private boolean edgeCandidate = false;
        private boolean edgeDragging = false;
        private VelocityTracker velocityTracker;

        EdgeSwipeFrameLayout(Context ctx) {
            super(ctx);
            this.edgeWidthPx = ThemePalette.dp(ctx, 24);
            this.touchSlop = ViewConfiguration.get(ctx).getScaledTouchSlop();
        }

        @Override
        public boolean onInterceptTouchEvent(MotionEvent ev) {
            if (activePage != PAGE_CHAT || drawer == null || drawer.isOpen()) {
                return false;
            }
            int action = ev.getActionMasked();
            if (action == MotionEvent.ACTION_DOWN) {
                downX = ev.getX();
                downY = ev.getY();
                edgeCandidate = downX <= edgeWidthPx;
                edgeDragging = false;
                resetTracker();
                if (edgeCandidate) {
                    velocityTracker = VelocityTracker.obtain();
                    velocityTracker.addMovement(ev);
                }
                return false;
            }
            if (action == MotionEvent.ACTION_MOVE && edgeCandidate) {
                if (velocityTracker != null) {
                    velocityTracker.addMovement(ev);
                }
                float dx = ev.getX() - downX;
                float dy = ev.getY() - downY;
                if (dx > touchSlop && Math.abs(dx) > Math.abs(dy) * 1.2f) {
                    edgeDragging = true;
                    drawer.onEdgeDragStart();
                    drawer.onEdgeDragMove(dx);
                    return true;
                }
                if (Math.abs(dy) > touchSlop && Math.abs(dy) >= Math.abs(dx)) {
                    edgeCandidate = false;
                    resetTracker();
                }
            }
            if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                edgeCandidate = false;
                edgeDragging = false;
                resetTracker();
            }
            return false;
        }

        @Override
        public boolean onTouchEvent(MotionEvent ev) {
            if (!edgeDragging || drawer == null) {
                return super.onTouchEvent(ev);
            }
            if (velocityTracker != null) {
                velocityTracker.addMovement(ev);
            }
            int action = ev.getActionMasked();
            if (action == MotionEvent.ACTION_MOVE) {
                drawer.onEdgeDragMove(ev.getX() - downX);
                return true;
            }
            if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                float vx = 0f;
                if (velocityTracker != null) {
                    velocityTracker.computeCurrentVelocity(1000);
                    vx = velocityTracker.getXVelocity();
                }
                resetTracker();
                edgeDragging = false;
                edgeCandidate = false;
                drawer.onEdgeDragEnd(vx);
                return true;
            }
            return true;
        }

        private void resetTracker() {
            if (velocityTracker != null) {
                velocityTracker.recycle();
                velocityTracker = null;
            }
        }
    }

    private void buildWorkspaceUi() {
        workspaceRoot = new EdgeSwipeFrameLayout(this);
        rootContainer.addView(workspaceRoot, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        workspaceColumn = new LinearLayout(this);
        workspaceColumn.setOrientation(LinearLayout.VERTICAL);
        workspaceRoot.addView(workspaceColumn, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        // 1. Minimalist PAGE_CHAT Top Bar + Pending Approval Light Banner
        buildChatTopBarAndBanner();

        // 2. Content Container (PAGE_CHAT + 3 Fullscreen Secondary Pages)
        contentContainer = new FrameLayout(this);
        workspaceColumn.addView(contentContainer, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));

        chatScreen = new ChatScreen(this, palette, new ChatScreen.Host() {
            @Override
            public void onSendMessage(String text, List<Models.MediaAttachment> attachments) {
                handleSendMessage(text, attachments);
            }

            @Override
            public void onStopGeneration() {
                if (!activeSessionId.isEmpty()) {
                    stream.stopGeneration(activeSessionId);
                }
            }

            @Override
            public void onRequestTakePhoto() {
                openSystemCamera();
            }

            @Override
            public void onRequestPickImage() {
                openSystemImagePicker();
            }

            @Override
            public void onRequestPickFile() {
                openSystemFilePicker();
            }

            @Override
            public void onModelEffortChanged(String modelId, String effort) {
                store.setSelectedModelId(modelId);
                store.setSelectedEffort(effort);
                updateChatTopBarState();
                if (!activeSessionId.isEmpty() && knownServerSessionIds.contains(activeSessionId)) {
                    api.patchSession(activeSessionId, null, modelId, null, null, null);
                }
            }

            @Override
            public void onRespondPermission(String requestId, boolean allow, String message, Map<String, String> answers) {
                if (!activeSessionId.isEmpty()) {
                    stream.respondPermission(activeSessionId, requestId, allow, message, answers);
                }
            }

            @Override
            public void onOpenUrl(String url) {
                openValidatedUrl(url);
            }

            @Override
            public void onSignMediaUrl(String path, final ChatScreen.MediaSignCallback cb) {
                api.signMediaUrl(path, new ClarvyApiClient.Callback<String>() {
                    @Override
                    public void onSuccess(String data) {
                        if (cb != null) {
                            cb.onSigned(data);
                        }
                    }

                    @Override
                    public void onError(int statusCode, String code, String message) {
                        if (cb != null) {
                            cb.onFailed();
                        }
                    }
                });
            }

            @Override
            public void onInvalidateSignedMediaUrl(String path) {
                if (api != null) {
                    api.invalidateSignedMediaCache(path);
                }
            }

            @Override
            public void onOpenOrDownloadMedia(Models.MediaAttachment att, String resolvedUrl) {
                openOrDownloadMediaFile(att, resolvedUrl);
            }

            @Override
            public void onRegenerateMessage(Models.ChatMessage assistantMsg) {
                handleRegenerateMessage(assistantMsg);
            }

            @Override
            public void onContinueFromRestart(Models.ChatMessage assistantMsg) {
                handleSendMessage("继续", new ArrayList<Models.MediaAttachment>());
            }

            @Override
            public void onRetryUserMessage(Models.ChatMessage failedUserMsg) {
                handleRetryUserMessage(failedUserMsg);
            }

            @Override
            public void onOpenInWorkbench(String path, String title) {
                String safePath = (path != null && !path.trim().isEmpty()) ? path.trim() : "/";
                String safeTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : "交互视图";
                openExploreRoute(safePath, safeTitle);
            }

            @Override
            public void onOpenBrowserHandoff(String url, String title) {
                openBrowserHandoff(url, title);
            }
        });
        chatScreen.setImageLoader(authImageLoader);
        chatScreen.setModelAndEffort(store.getSelectedModelId(), store.getSelectedEffort());
        contentContainer.addView(chatScreen, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        tasksScreen = new TasksScreen(this, api, palette, new TasksScreen.Host() {
            @Override
            public void onBack() {
                navigateToPage(PAGE_CHAT);
            }

            @Override
            public void onPendingCountChanged(int count) {
                pendingApprovalCount = Math.max(0, count);
                updatePendingIndicators();
            }
        });
        tasksScreen.setVisibility(View.GONE);
        contentContainer.addView(tasksScreen, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        workbenchScreen = new WorkbenchScreen(this, api, palette, new WorkbenchScreen.Host() {
            @Override
            public void onBack() {
                navigateToPage(PAGE_CHAT);
            }
        });
        workbenchScreen.setFileChooserHandler(new WorkbenchScreen.FileChooserHandler() {
            @Override
            public boolean onShowFileChooser(ValueCallback<Uri[]> callback,
                                             WebChromeClient.FileChooserParams params) {
                return handleWebViewFileChooser(callback, params);
            }
        });
        workbenchScreen.setVisibility(View.GONE);
        contentContainer.addView(workbenchScreen, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        settingsScreen = new SettingsScreen(this, api, store, stream, palette, new SettingsScreen.Host() {
            @Override
            public void onBack() {
                navigateToPage(PAGE_CHAT);
            }

            @Override
            public void onThemeChanged(String newMode) {
                store.setThemeMode(newMode);
                applyCurrentTheme();
            }

            @Override
            public void onServerChanged(String newBaseUrl) {
                sessionLoadSeq++;
                sessionSearchSeq++;
                cancelOfflineBannerDebounce();
                showOfflineBanner = false;
                updateOfflineBannerVisibility();
                stream.resetAll();
                store.clearCaches();
                api.clearSignedMediaCache();
                if (authImageLoader != null) {
                    authImageLoader.clearCache();
                }
                if (chatScreen != null) {
                    chatScreen.clearTransientCaches();
                    chatScreen.setMessages(new ArrayList<Models.ChatMessage>(), false);
                }
                try {
                    CookieManager cm = CookieManager.getInstance();
                    cm.removeAllCookies(null);
                    cm.flush();
                } catch (Exception ignored) {
                }
                sessions.clear();
                projects.clear();
                knownServerSessionIds.clear();
                streamingSessionIds.clear();
                sessionsNextCursor = 0L;
                sessionsHasMore = false;
                sessionsLoadingMore = false;
                activeSessionId = "";
                pendingApprovalCount = 0;
                store.setBaseUrl(newBaseUrl);
                if (drawer != null) {
                    drawer.setData(sessions, projects, activeSessionId);
                }
                stream.connect();
                bootstrapRemoteData();
                if (workbenchInitialized && workbenchScreen != null) {
                    workbenchScreen.reloadWithAuth();
                }
            }

            @Override
            public void onClearImageCache() {
                if (api != null) {
                    api.clearSignedMediaCache();
                }
                if (authImageLoader != null) {
                    authImageLoader.clearCache();
                }
                if (chatScreen != null) {
                    chatScreen.clearTransientCaches();
                }
            }

            @Override
            public void onLoggedOut() {
                handleLoggedOut();
            }
        });
        settingsScreen.setVisibility(View.GONE);
        contentContainer.addView(settingsScreen, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        // 3. Slide-out Drawer Overlay (Zero Bottom 4-Tab Bar!)
        drawer = new DrawerController(this, palette, new DrawerController.Host() {
            @Override
            public void onSelectSession(Models.SessionMeta session) {
                navigateToPage(PAGE_CHAT);
                selectSession(session, true);
            }

            @Override
            public void onNewChat() {
                navigateToPage(PAGE_CHAT);
                startFreshLocalSession();
            }

            @Override
            public void onSearchQueryChanged(final String query) {
                final long qSeq = ++sessionSearchSeq;
                if (query != null && query.length() >= 2) {
                    api.searchSessions(query, new ClarvyApiClient.Callback<List<Models.SessionMeta>>() {
                        @Override
                        public void onSuccess(List<Models.SessionMeta> data) {
                            if (qSeq != sessionSearchSeq || drawer == null) {
                                return;
                            }
                            List<Models.SessionMeta> results = data == null
                                    ? new ArrayList<Models.SessionMeta>()
                                    : data;
                            for (int i = 0; i < results.size(); i++) {
                                Models.SessionMeta s = results.get(i);
                                if (s != null && s.id != null && !s.id.isEmpty()) {
                                    knownServerSessionIds.add(s.id);
                                }
                            }
                            drawer.setSearchResults(query, results);
                        }

                        @Override
                        public void onError(int statusCode, String code, String message) {}
                    });
                }
            }

            @Override
            public void onLoadMoreSessions() {
                loadMoreSessions();
            }

            @Override
            public void onRenameSession(final Models.SessionMeta session, final String newTitle) {
                if (session == null || session.id == null) return;
                api.patchSession(session.id, newTitle, null, null, null, new ClarvyApiClient.Callback<Boolean>() {
                    @Override
                    public void onSuccess(Boolean ok) {
                        session.title = newTitle;
                        store.saveCachedSessions(sessions);
                        drawer.setData(sessions, projects, activeSessionId);
                        updateChatTopBarState();
                    }

                    @Override
                    public void onError(int statusCode, String code, String message) {
                        Toast.makeText(MainActivity.this, "重命名失败", Toast.LENGTH_SHORT).show();
                    }
                });
            }

            @Override
            public void onTogglePinSession(final Models.SessionMeta session, final boolean pinned) {
                if (session == null || session.id == null) return;
                api.patchSession(session.id, null, null, pinned, null, new ClarvyApiClient.Callback<Boolean>() {
                    @Override
                    public void onSuccess(Boolean ok) {
                        session.pinned = pinned;
                        store.saveCachedSessions(sessions);
                        drawer.setData(sessions, projects, activeSessionId);
                    }

                    @Override
                    public void onError(int statusCode, String code, String message) {
                        Toast.makeText(MainActivity.this, "操作失败", Toast.LENGTH_SHORT).show();
                    }
                });
            }

            @Override
            public void onDeleteSession(final Models.SessionMeta session) {
                if (session == null || session.id == null) return;
                api.deleteSession(session.id, new ClarvyApiClient.Callback<Boolean>() {
                    @Override
                    public void onSuccess(Boolean ok) {
                        removeSessionLocally(session.id);
                    }

                    @Override
                    public void onError(int statusCode, String code, String message) {
                        Toast.makeText(MainActivity.this, "删除失败", Toast.LENGTH_SHORT).show();
                    }
                });
            }

            @Override
            public void onOpenReminders() {
                openRemindersPage(pendingApprovalCount > 0 ? 0 : 1);
            }

            @Override
            public void onOpenExplore() {
                openExploreHome();
            }

            @Override
            public void onOpenSettings() {
                navigateToPage(PAGE_SETTINGS);
            }
        });
        workspaceRoot.addView(drawer.getOverlayView(), new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
    }

    private void buildChatTopBarAndBanner() {
        topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setPadding(ThemePalette.dp(this, 6), 0, ThemePalette.dp(this, 6), 0);
        workspaceColumn.addView(topBar, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, ThemePalette.dp(this, 52)));

        // Element 1 (Left): Hamburger Drawer Button (only running blue dot, NEVER pending approval dot)
        menuBtn = new FrameLayout(this);
        menuBtn.setClickable(true);
        menuBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (chatScreen != null) {
                    chatScreen.hideKeyboard();
                }
                if (drawer != null) {
                    drawer.open();
                }
            }
        });
        topBar.addView(menuBtn, new LinearLayout.LayoutParams(
                ThemePalette.dp(this, 44), ThemePalette.dp(this, 44)));

        menuIcon = new ImageView(this);
        menuIcon.setImageResource(R.drawable.ic_menu);
        FrameLayout.LayoutParams miLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(this, 21), ThemePalette.dp(this, 21));
        miLp.gravity = Gravity.CENTER;
        menuBtn.addView(menuIcon, miLp);

        menuRunningDot = new View(this);
        menuRunningDot.setVisibility(View.GONE);
        FrameLayout.LayoutParams mbLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(this, 7), ThemePalette.dp(this, 7));
        mbLp.gravity = Gravity.TOP | Gravity.END;
        mbLp.topMargin = ThemePalette.dp(this, 10);
        mbLp.rightMargin = ThemePalette.dp(this, 9);
        menuBtn.addView(menuRunningDot, mbLp);

        // Element 2 (Center): Session Title + Micro Model Selector ("当前模型名 ▾") — Sole Model Entry
        titleCluster = new LinearLayout(this);
        titleCluster.setOrientation(LinearLayout.VERTICAL);
        titleCluster.setGravity(Gravity.CENTER);
        titleCluster.setClickable(true);
        titleCluster.setPadding(ThemePalette.dp(this, 8), ThemePalette.dp(this, 2),
                ThemePalette.dp(this, 8), ThemePalette.dp(this, 2));
        titleCluster.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (activePage == PAGE_CHAT && chatScreen != null) {
                    chatScreen.openModelPicker();
                }
            }
        });
        topBar.addView(titleCluster, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.MATCH_PARENT, 1f));

        topTitleView = new TextView(this);
        topTitleView.setText(R.string.app_name);
        topTitleView.setSingleLine(true);
        topTitleView.setEllipsize(TextUtils.TruncateAt.END);
        topTitleView.setGravity(Gravity.CENTER);
        topTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
        topTitleView.setTypeface(ThemePalette.FONT_SANS_BOLD);
        titleCluster.addView(topTitleView, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        topModelLabelView = new TextView(this);
        topModelLabelView.setSingleLine(true);
        topModelLabelView.setEllipsize(TextUtils.TruncateAt.END);
        topModelLabelView.setGravity(Gravity.CENTER);
        topModelLabelView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        LinearLayout.LayoutParams tmpLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        tmpLp.topMargin = ThemePalette.dp(this, 1);
        titleCluster.addView(topModelLabelView, tmpLp);

        // Element 3 (Right): New Chat Icon Button
        newChatBtn = new FrameLayout(this);
        newChatBtn.setClickable(true);
        newChatBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                startFreshLocalSession();
            }
        });
        topBar.addView(newChatBtn, new LinearLayout.LayoutParams(
                ThemePalette.dp(this, 44), ThemePalette.dp(this, 44)));

        newChatIcon = new ImageView(this);
        newChatIcon.setImageResource(R.drawable.ic_compose);
        FrameLayout.LayoutParams nciLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(this, 20), ThemePalette.dp(this, 20));
        nciLp.gravity = Gravity.CENTER;
        newChatBtn.addView(newChatIcon, nciLp);

        topBarDivider = new View(this);
        workspaceColumn.addView(topBarDivider, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, Math.max(1, ThemePalette.dp(this, 1))));

        // Warm Pending Approval Light Banner (visible only on PAGE_CHAT when pendingApprovalCount > 0)
        pendingBanner = new LinearLayout(this);
        pendingBanner.setOrientation(LinearLayout.HORIZONTAL);
        pendingBanner.setGravity(Gravity.CENTER_VERTICAL);
        pendingBanner.setClickable(true);
        pendingBanner.setVisibility(View.GONE);
        pendingBanner.setPadding(ThemePalette.dp(this, 14), ThemePalette.dp(this, 9),
                ThemePalette.dp(this, 14), ThemePalette.dp(this, 9));
        pendingBanner.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                openRemindersPage(0);
            }
        });
        LinearLayout.LayoutParams pbLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        pbLp.leftMargin = ThemePalette.dp(this, 12);
        pbLp.rightMargin = ThemePalette.dp(this, 12);
        pbLp.topMargin = ThemePalette.dp(this, 8);
        pbLp.bottomMargin = ThemePalette.dp(this, 2);
        workspaceColumn.addView(pendingBanner, pbLp);

        pendingBannerDot = new View(this);
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(this, 7), ThemePalette.dp(this, 7));
        dotLp.rightMargin = ThemePalette.dp(this, 8);
        pendingBanner.addView(pendingBannerDot, dotLp);

        pendingBannerText = new TextView(this);
        pendingBannerText.setSingleLine(true);
        pendingBannerText.setEllipsize(TextUtils.TruncateAt.END);
        pendingBannerText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        pendingBannerText.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        pendingBanner.addView(pendingBannerText, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        // Soft .oc-status-banner gray-amber offline reconnect bar (visible on DISCONNECTED, auto-hides on READY)
        offlineBanner = new LinearLayout(this);
        offlineBanner.setOrientation(LinearLayout.HORIZONTAL);
        offlineBanner.setGravity(Gravity.CENTER_VERTICAL);
        offlineBanner.setClickable(true);
        offlineBanner.setVisibility(View.GONE);
        offlineBanner.setPadding(ThemePalette.dp(this, 14), ThemePalette.dp(this, 8),
                ThemePalette.dp(this, 14), ThemePalette.dp(this, 8));
        offlineBanner.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (offlineBannerText != null) {
                    offlineBannerText.setText("正在重新连接…");
                }
                if (stream != null) {
                    stream.connect();
                }
            }
        });
        LinearLayout.LayoutParams obLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        obLp.leftMargin = ThemePalette.dp(this, 12);
        obLp.rightMargin = ThemePalette.dp(this, 12);
        obLp.topMargin = ThemePalette.dp(this, 6);
        obLp.bottomMargin = ThemePalette.dp(this, 2);
        workspaceColumn.addView(offlineBanner, obLp);

        offlineBannerDot = new View(this);
        LinearLayout.LayoutParams odLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(this, 7), ThemePalette.dp(this, 7));
        odLp.rightMargin = ThemePalette.dp(this, 8);
        offlineBanner.addView(offlineBannerDot, odLp);

        offlineBannerText = new TextView(this);
        offlineBannerText.setText("连接已断开 · 点击立即重连");
        offlineBannerText.setSingleLine(true);
        offlineBannerText.setEllipsize(TextUtils.TruncateAt.END);
        offlineBannerText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        offlineBannerText.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        offlineBanner.addView(offlineBannerText, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
    }

    private void applyCurrentTheme() {
        palette = ThemePalette.resolve(this, store.getThemeMode());
        ThemePalette.applySystemBars(this, palette);
        rootContainer.setBackgroundColor(palette.bg);

        if (loginView != null) {
            loginView.applyTheme(palette);
            return;
        }
        if (workspaceRoot == null) {
            return;
        }
        int stroke1 = Math.max(1, ThemePalette.dp(this, 1));
        float rFull = ThemePalette.dp(this, 999);
        float rMd = ThemePalette.dp(this, 10);

        workspaceColumn.setBackgroundColor(palette.bg);
        topBar.setBackgroundColor(palette.bg);
        topBarDivider.setBackgroundColor(palette.border);
        menuBtn.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rFull, palette.active));
        menuIcon.setColorFilter(palette.fg, PorterDuff.Mode.SRC_IN);
        newChatBtn.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rFull, palette.active));
        newChatIcon.setColorFilter(palette.fg, PorterDuff.Mode.SRC_IN);
        titleCluster.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rMd, palette.active));

        topTitleView.setTextColor(palette.fg);
        topModelLabelView.setTextColor(palette.faint);

        pendingBanner.setBackground(ThemePalette.rippleRounded(
                palette.warningSoft, ThemePalette.withAlpha(palette.warning, 72), stroke1, rMd, palette.active));
        pendingBannerDot.setBackground(ThemePalette.circle(palette.warning, 0, 0));
        pendingBannerText.setTextColor(palette.warning);

        if (offlineBanner != null && offlineBannerDot != null && offlineBannerText != null) {
            offlineBanner.setBackground(ThemePalette.rippleRounded(
                    palette.warningBannerBg, palette.warningBannerBorder, stroke1, rMd, palette.active));
            offlineBannerDot.setBackground(ThemePalette.circle(palette.warning, 0, 0));
            offlineBannerText.setTextColor(palette.warning);
        }

        updateMenuRunningDot();
        updatePendingIndicators();
        updateOfflineBannerVisibility();

        if (chatScreen != null) chatScreen.applyTheme(palette);
        if (tasksScreen != null) tasksScreen.applyTheme(palette);
        if (workbenchScreen != null) workbenchScreen.applyTheme(palette);
        if (settingsScreen != null) settingsScreen.applyTheme(palette);
        if (drawer != null) drawer.applyTheme(palette);
    }

    private void navigateToPage(int page) {
        if (activePage == PAGE_CHAT && page != PAGE_CHAT && chatScreen != null) {
            chatScreen.hideKeyboard();
        }
        activePage = page;

        boolean isChat = (page == PAGE_CHAT);
        if (topBar != null) topBar.setVisibility(isChat ? View.VISIBLE : View.GONE);
        if (topBarDivider != null) topBarDivider.setVisibility(isChat ? View.VISIBLE : View.GONE);

        if (chatScreen != null) chatScreen.setVisibility(page == PAGE_CHAT ? View.VISIBLE : View.GONE);
        if (tasksScreen != null) tasksScreen.setVisibility(page == PAGE_REMINDERS ? View.VISIBLE : View.GONE);
        if (workbenchScreen != null) {
            workbenchScreen.setVisibility(page == PAGE_EXPLORE ? View.VISIBLE : View.GONE);
            if (page == PAGE_EXPLORE) {
                workbenchScreen.onHostResume();
            } else {
                workbenchScreen.onHostPause();
            }
        }
        if (settingsScreen != null) settingsScreen.setVisibility(page == PAGE_SETTINGS ? View.VISIBLE : View.GONE);

        updateChatTopBarState();
        updatePendingIndicators();
        updateOfflineBannerVisibility();
        applyWindowInsetsToCurrentUi(lastTopInset, lastNavBottomInset, lastImeBottomInset);

        if (page == PAGE_REMINDERS && tasksScreen != null) {
            tasksScreen.refreshAll();
        } else if (page == PAGE_SETTINGS && settingsScreen != null) {
            settingsScreen.refreshStatus();
        }
    }

    private void openRemindersPage(int sectionIndex) {
        navigateToPage(PAGE_REMINDERS);
        if (tasksScreen != null) {
            tasksScreen.openSection(sectionIndex);
        }
    }

    private void openExploreHome() {
        navigateToPage(PAGE_EXPLORE);
        if (workbenchScreen != null) {
            workbenchInitialized = true;
            workbenchScreen.showExploreHome();
        }
    }

    private void openExploreRoute(String path, String title) {
        navigateToPage(PAGE_EXPLORE);
        if (workbenchScreen != null) {
            workbenchInitialized = true;
            workbenchScreen.openRoute(path, title);
        }
    }

    private void openBrowserHandoff(String url, String title) {
        navigateToPage(PAGE_EXPLORE);
        if (workbenchScreen != null) {
            workbenchInitialized = true;
            String safeTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : "接管浏览器";
            workbenchScreen.openTakeoverUrl(url, safeTitle);
        }
    }

    private void cancelOfflineBannerDebounce() {
        if (offlineBannerTimerPending) {
            mainHandler.removeCallbacks(showOfflineBannerRunnable);
            offlineBannerTimerPending = false;
        }
    }

    private void updateOfflineBannerVisibility() {
        if (offlineBanner == null) {
            return;
        }
        if (activePage == PAGE_CHAT && showOfflineBanner) {
            if (offlineBannerText != null) {
                ChatStreamController.ConnectionState live = stream != null
                        ? stream.getState()
                        : ChatStreamController.ConnectionState.DISCONNECTED;
                if (live == ChatStreamController.ConnectionState.RECONNECTING) {
                    offlineBannerText.setText("正在重连… · 点击立即重试");
                } else {
                    offlineBannerText.setText("连接已断开 · 点击立即重连");
                }
            }
            offlineBanner.setVisibility(View.VISIBLE);
        } else {
            offlineBanner.setVisibility(View.GONE);
        }
    }

    private void updateChatTopBarState() {
        if (topTitleView == null || topModelLabelView == null) {
            return;
        }
        String title = getString(R.string.app_name);
        for (int i = 0; i < sessions.size(); i++) {
            Models.SessionMeta s = sessions.get(i);
            if (activeSessionId.equals(s.id) && s.title != null && !s.title.trim().isEmpty()) {
                title = s.title.trim();
                break;
            }
        }
        topTitleView.setText(title);
        String modelName = chatScreen != null ? chatScreen.getCurrentModelDisplayName() : "默认模型";
        topModelLabelView.setText(modelName + " ▾");
    }

    private void updateMenuRunningDot() {
        if (menuRunningDot == null || palette == null) {
            return;
        }
        boolean anyRunning = (!activeSessionId.isEmpty() && stream != null && stream.isStreaming(activeSessionId));
        if (!anyRunning) {
            for (int i = 0; i < sessions.size(); i++) {
                Models.SessionMeta s = sessions.get(i);
                if (s != null && "running".equalsIgnoreCase(s.runState)) {
                    anyRunning = true;
                    break;
                }
            }
        }
        if (anyRunning) {
            menuRunningDot.setVisibility(View.VISIBLE);
            menuRunningDot.setBackground(ThemePalette.circle(palette.accent, 0, 0));
        } else {
            menuRunningDot.setVisibility(View.GONE);
        }
    }

    private void updatePendingIndicators() {
        if (drawer != null) {
            drawer.setPendingCount(pendingApprovalCount);
        }
        if (pendingBanner != null && pendingBannerText != null) {
            if (activePage == PAGE_CHAT && pendingApprovalCount > 0) {
                pendingBannerText.setText("有 " + pendingApprovalCount + " 项操作等你确认 · 去查看 →");
                pendingBanner.setVisibility(View.VISIBLE);
            } else {
                pendingBanner.setVisibility(View.GONE);
            }
        }
    }

    private void setupStreamListener() {
        stream.setListener(new ChatStreamController.Listener() {
            @Override
            public void onConnectionStateChanged(ChatStreamController.ConnectionState state, String detail) {
                if (state == ChatStreamController.ConnectionState.READY) {
                    cancelOfflineBannerDebounce();
                    showOfflineBanner = false;
                    updateOfflineBannerVisibility();
                } else if (state == ChatStreamController.ConnectionState.DISCONNECTED
                        || state == ChatStreamController.ConnectionState.RECONNECTING) {
                    if (showOfflineBanner) {
                        updateOfflineBannerVisibility();
                    } else if (!offlineBannerTimerPending) {
                        offlineBannerTimerPending = true;
                        mainHandler.postDelayed(showOfflineBannerRunnable, OFFLINE_BANNER_DEBOUNCE_MS);
                    }
                }
                if (chatScreen != null) {
                    if (state == ChatStreamController.ConnectionState.COLD_START) {
                        chatScreen.setStageStatus("cold_start", HumanCopy.stageStatus("cold_start", detail));
                    } else if (state == ChatStreamController.ConnectionState.RECONNECTING) {
                        chatScreen.setStageStatus("retrying", HumanCopy.stageStatus("retrying", detail));
                    } else if (state == ChatStreamController.ConnectionState.READY) {
                        chatScreen.setStageStatus("", "");
                    }
                }
                if (settingsScreen != null && activePage == PAGE_SETTINGS) {
                    settingsScreen.refreshStatus();
                }
            }

            @Override
            public void onTurnStatusChanged(String sessionId, String status, String detail) {
                if (activeSessionId.equals(sessionId) && chatScreen != null) {
                    chatScreen.setStageStatus(status, detail);
                }
                updateMenuRunningDot();
            }

            @Override
            public void onStreamingTextDelta(String sessionId, String msgId, String thinkingText, String rawText) {
                if (activeSessionId.equals(sessionId) && chatScreen != null) {
                    chatScreen.updateStreamingMessage(msgId, thinkingText, rawText);
                }
            }

            @Override
            public void onMessagesUpdated(String sessionId, List<Models.ChatMessage> messages, boolean streaming, String completedPreview) {
                boolean wasStreaming = streamingSessionIds.contains(sessionId);
                if (streaming) {
                    streamingSessionIds.add(sessionId);
                } else {
                    streamingSessionIds.remove(sessionId);
                }
                if (messages != null) {
                    store.saveCachedMessagesAsync(sessionId, messages, !streaming);
                }
                if (activeSessionId.equals(sessionId) && chatScreen != null) {
                    chatScreen.setMessages(messages, streaming);
                    if (!streaming) {
                        chatScreen.setStageStatus("", "");
                    }
                }
                updateMenuRunningDot();
                if (wasStreaming && !streaming && !isAppInForeground && completedPreview != null) {
                    LocalNotifier.notifyTurnCompleted(
                            MainActivity.this, sessionId, resolveSessionTitle(sessionId), completedPreview);
                }
                if (!streaming) {
                    refreshSessionListSilently();
                }
            }

            @Override
            public void onPermissionRequest(String sessionId, Models.PermissionRequestItem request) {
                if (activeSessionId.equals(sessionId) && chatScreen != null) {
                    chatScreen.scrollToBottom(true);
                }
                if (!isAppInForeground && request != null) {
                    String summary = request.isAskUserQuestion
                            ? "从简有几个选项需要你确认"
                            : ("请求确认：" + HumanCopy.toolLabel(request.toolName));
                    LocalNotifier.notifyApprovalNeeded(
                            MainActivity.this, sessionId, resolveSessionTitle(sessionId), summary);
                }
            }

            @Override
            public void onPermissionSettled(String sessionId, String requestId, String behavior) {
                // Updated messages will arrive via onMessagesUpdated
            }

            @Override
            public void onErrorNotice(String sessionId, String title, String message) {
                String raw = (message != null && !message.trim().isEmpty())
                        ? message.trim()
                        : ((title != null && !title.trim().isEmpty()) ? title.trim() : "");
                Toast.makeText(MainActivity.this, HumanCopy.friendlyError(0, "NOTICE", raw), Toast.LENGTH_LONG).show();
            }

            @Override
            public void onCostCharged(String balanceAfter) {
                Models.UserProfile u = store.getUser();
                if (u != null && balanceAfter != null && !balanceAfter.trim().isEmpty()) {
                    u.credits = balanceAfter.trim();
                    store.saveUser(u);
                    if (drawer != null) {
                        drawer.setUser(u);
                    }
                }
            }

            @Override
            public void onNeedFullHistoryReload(String sessionId) {
                if (activeSessionId.equals(sessionId)) {
                    loadSessionHistoryFromServer(sessionId);
                }
            }
        });
    }

    private void bootstrapRemoteData() {
        requestNotificationsPermissionIfNeeded();
        api.fetchMe(new ClarvyApiClient.Callback<Models.UserProfile>() {
            @Override
            public void onSuccess(Models.UserProfile data) {
                if (data != null) {
                    store.saveUser(data);
                    if (drawer != null) {
                        drawer.setUser(data);
                    }
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {}
        });

        api.listModels(new ClarvyApiClient.Callback<List<Models.ModelInfo>>() {
            @Override
            public void onSuccess(List<Models.ModelInfo> data) {
                models.clear();
                if (data != null) {
                    models.addAll(data);
                }
                String selModel = store.getSelectedModelId();
                if ((selModel == null || selModel.isEmpty()) && !models.isEmpty()) {
                    selModel = models.get(0).id;
                    store.setSelectedModelId(selModel);
                }
                if (chatScreen != null) {
                    chatScreen.setModels(models, selModel, store.getSelectedEffort());
                }
                updateChatTopBarState();
            }

            @Override
            public void onError(int statusCode, String code, String message) {}
        });

        api.listProjects(new ClarvyApiClient.Callback<List<Models.ChatProject>>() {
            @Override
            public void onSuccess(List<Models.ChatProject> data) {
                projects.clear();
                if (data != null) {
                    projects.addAll(data);
                }
                if (drawer != null) {
                    drawer.setData(sessions, projects, activeSessionId);
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {}
        });

        refreshSessionListSilently();

        api.listPendingDecisions(new ClarvyApiClient.Callback<List<Models.PendingDecision>>() {
            @Override
            public void onSuccess(List<Models.PendingDecision> data) {
                pendingApprovalCount = data == null ? 0 : data.size();
                updatePendingIndicators();
            }

            @Override
            public void onError(int statusCode, String code, String message) {}
        });
    }

    private void refreshSessionListSilently() {
        api.listSessionsPage(SESSION_PAGE_SIZE, 0L, new ClarvyApiClient.Callback<Models.SessionPage>() {
            @Override
            public void onSuccess(Models.SessionPage page) {
                if (page == null || page.sessions == null) return;
                List<Models.SessionMeta> fresh = page.sessions;
                sessions.clear();
                sessions.addAll(fresh);
                knownServerSessionIds.clear();
                for (int i = 0; i < fresh.size(); i++) {
                    Models.SessionMeta sm = fresh.get(i);
                    if (sm != null && sm.id != null) {
                        knownServerSessionIds.add(sm.id);
                        if (sm.agentId != null && !sm.agentId.trim().isEmpty()) {
                            stream.setSessionAgentId(sm.id, sm.agentId.trim());
                        }
                    }
                }
                sessionsNextCursor = page.nextCursor;
                sessionsHasMore = page.hasMore && page.nextCursor > 0L;
                sessionsLoadingMore = false;
                store.saveCachedSessions(sessions);
                if (drawer != null) {
                    drawer.setData(sessions, projects, activeSessionId);
                    drawer.setPaginationState(sessionsHasMore, false);
                }
                updateChatTopBarState();
                updateMenuRunningDot();
                // Cold-start running session hydration if metadata arrived after initial selection
                if (activeSessionId != null && !activeSessionId.isEmpty()
                        && isSessionRunning(activeSessionId)
                        && !stream.isStreaming(activeSessionId)) {
                    hydrateRunningSessionFromServer(activeSessionId, sessionLoadSeq);
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {}
        });
    }

    private void loadMoreSessions() {
        if (sessionsLoadingMore || !sessionsHasMore || sessionsNextCursor <= 0L) {
            if (drawer != null) {
                drawer.setPaginationState(sessionsHasMore, false);
            }
            return;
        }
        sessionsLoadingMore = true;
        final long requestedCursor = sessionsNextCursor;
        if (drawer != null) {
            drawer.setPaginationState(sessionsHasMore, true);
        }
        api.listSessionsPage(SESSION_PAGE_SIZE, requestedCursor, new ClarvyApiClient.Callback<Models.SessionPage>() {
            @Override
            public void onSuccess(Models.SessionPage page) {
                sessionsLoadingMore = false;
                if (page == null) {
                    if (drawer != null) {
                        drawer.setPaginationState(sessionsHasMore, false);
                    }
                    return;
                }
                Set<String> existingIds = new HashSet<String>();
                for (int i = 0; i < sessions.size(); i++) {
                    if (sessions.get(i).id != null) {
                        existingIds.add(sessions.get(i).id);
                    }
                }
                int added = 0;
                if (page.sessions != null) {
                    for (int i = 0; i < page.sessions.size(); i++) {
                        Models.SessionMeta s = page.sessions.get(i);
                        if (s != null && s.id != null && !existingIds.contains(s.id)) {
                            sessions.add(s);
                            existingIds.add(s.id);
                            knownServerSessionIds.add(s.id);
                            added++;
                        }
                    }
                }
                long next = page.nextCursor;
                boolean cursorAdvanced = next > 0L && next != requestedCursor;
                sessionsNextCursor = next;
                sessionsHasMore = page.hasMore && cursorAdvanced && added > 0;
                store.saveCachedSessions(sessions);
                if (drawer != null) {
                    drawer.setData(sessions, projects, activeSessionId);
                    drawer.setPaginationState(sessionsHasMore, false);
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {
                sessionsLoadingMore = false;
                if (drawer != null) {
                    drawer.setPaginationState(sessionsHasMore, false);
                }
            }
        });
    }

    private boolean isSessionRunning(String sessionId) {
        if (sessionId == null || sessionId.isEmpty()) {
            return false;
        }
        for (int i = 0; i < sessions.size(); i++) {
            Models.SessionMeta s = sessions.get(i);
            if (s != null && sessionId.equals(s.id)) {
                return "running".equalsIgnoreCase(s.runState);
            }
        }
        return false;
    }

    private void startFreshLocalSession() {
        sessionLoadSeq++;
        activeSessionId = "s_" + UUID.randomUUID().toString();
        store.setActiveSessionId(activeSessionId);
        List<Models.ChatMessage> empty = new ArrayList<Models.ChatMessage>();
        stream.setActiveSession(activeSessionId, empty);
        if (chatScreen != null) {
            chatScreen.setActiveSessionId(activeSessionId);
            chatScreen.resetSessionUi();
        }
        if (drawer != null) {
            drawer.setActiveSessionId(activeSessionId);
        }
        updateChatTopBarState();
        updateMenuRunningDot();
    }

    private void selectSession(Models.SessionMeta session, boolean fetchRemote) {
        if (session == null || session.id == null || session.id.trim().isEmpty()) {
            return;
        }
        stream.setSessionAgentId(session.id.trim(), session.agentId);
        if (session.modelId != null && !session.modelId.trim().isEmpty()) {
            store.setSelectedModelId(session.modelId.trim());
            if (chatScreen != null) {
                chatScreen.setModelAndEffort(session.modelId.trim(), store.getSelectedEffort());
            }
        }
        if (session.unread) {
            session.unread = false;
            api.markSessionRead(session.id, null);
        }
        selectSessionById(session.id.trim(), fetchRemote);
    }

    private void selectSessionById(String sessionId, boolean fetchRemote) {
        final long seq = ++sessionLoadSeq;
        activeSessionId = sessionId;
        store.setActiveSessionId(sessionId);
        stream.setSessionAgentId(sessionId, resolveSessionAgentId(sessionId));
        LocalNotifier.cancelForSession(this, sessionId);
        if (drawer != null) {
            drawer.setActiveSessionId(sessionId);
        }
        if (chatScreen != null) {
            chatScreen.setActiveSessionId(sessionId);
            chatScreen.resetSessionUi();
        }

        // Always inspect in-memory live stream snapshot first before disk cache
        boolean currentlyStreaming = stream.isStreaming(sessionId);
        List<Models.ChatMessage> memSnapshot = stream.getSessionMessagesSnapshot(sessionId);
        if (currentlyStreaming && memSnapshot != null && !memSnapshot.isEmpty()) {
            stream.setActiveSession(sessionId, memSnapshot);
            if (chatScreen != null) {
                chatScreen.setMessages(memSnapshot, true);
            }
            updateChatTopBarState();
            updateMenuRunningDot();
            // Do NOT let stale REST history overwrite an active live stream
            return;
        }

        if (memSnapshot != null && !memSnapshot.isEmpty()) {
            stream.setActiveSession(sessionId, memSnapshot);
            if (chatScreen != null) {
                chatScreen.setMessages(memSnapshot, stream.isStreaming(sessionId));
            }
            updateChatTopBarState();
            updateMenuRunningDot();
        } else {
            List<Models.ChatMessage> memCached = store.getCachedMessagesFromMemory(sessionId);
            if (memCached != null) {
                stream.setActiveSession(sessionId, memCached);
                if (chatScreen != null) {
                    chatScreen.setMessages(memCached, stream.isStreaming(sessionId));
                }
                updateChatTopBarState();
                updateMenuRunningDot();
            } else {
                // Zero main-thread disk JSON stall during drawer close animation
                stream.setActiveSession(sessionId, new ArrayList<Models.ChatMessage>());
                if (chatScreen != null) {
                    chatScreen.setMessages(new ArrayList<Models.ChatMessage>(), false);
                }
                updateChatTopBarState();
                updateMenuRunningDot();
                store.getCachedMessagesAsync(sessionId, mainHandler, new ClarvyStore.MessagesCallback() {
                    @Override
                    public void onLoaded(List<Models.ChatMessage> cached) {
                        if (seq != sessionLoadSeq || !activeSessionId.equals(sessionId)) {
                            return;
                        }
                        if (stream.isStreaming(sessionId)) {
                            return;
                        }
                        if (cached != null && !cached.isEmpty()) {
                            List<Models.ChatMessage> cur = chatScreen != null ? chatScreen.getMessagesSnapshot() : null;
                            if (cur == null || cur.isEmpty()) {
                                stream.setActiveSession(sessionId, cached);
                                if (chatScreen != null) {
                                    chatScreen.setMessages(cached, false);
                                }
                            }
                        }
                    }
                });
            }
        }

        if (fetchRemote || knownServerSessionIds.contains(sessionId)) {
            loadSessionHistoryFromServer(sessionId, seq);
        } else if (isSessionRunning(sessionId)) {
            hydrateRunningSessionFromServer(sessionId, seq);
        }
    }

    private void loadSessionHistoryFromServer(final String sessionId) {
        final long seq = ++sessionLoadSeq;
        loadSessionHistoryFromServer(sessionId, seq);
    }

    private void loadSessionHistoryFromServer(final String sessionId, final long seq) {
        if (stream.isStreaming(sessionId)) {
            return;
        }
        api.fetchSessionMessages(sessionId, new ClarvyApiClient.Callback<List<Models.ChatMessage>>() {
            @Override
            public void onSuccess(List<Models.ChatMessage> data) {
                if (data == null) return;
                // Strict ABA sequence check and active-stream protection
                if (seq != sessionLoadSeq || !activeSessionId.equals(sessionId)) {
                    return;
                }
                if (stream.isStreaming(sessionId)) {
                    return;
                }
                store.saveCachedMessagesAsync(sessionId, data, true);
                stream.setActiveSession(sessionId, data);
                if (chatScreen != null) {
                    List<Models.ChatMessage> cur = chatScreen.getMessagesSnapshot();
                    if (!isMessageListEquivalent(cur, data)) {
                        chatScreen.setMessages(data, false);
                    }
                }
                // Auto-hydrate live units for in-flight running sessions
                if (isSessionRunning(sessionId)) {
                    hydrateRunningSessionFromServer(sessionId, seq);
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {
                if (seq == sessionLoadSeq && activeSessionId.equals(sessionId)
                        && isSessionRunning(sessionId) && !stream.isStreaming(sessionId)) {
                    hydrateRunningSessionFromServer(sessionId, seq);
                }
            }
        });
    }

    private static boolean isMessageListEquivalent(List<Models.ChatMessage> a, List<Models.ChatMessage> b) {
        if (a == b) {
            return true;
        }
        if (a == null || b == null || a.size() != b.size()) {
            return false;
        }
        for (int i = 0; i < a.size(); i++) {
            Models.ChatMessage ma = a.get(i);
            Models.ChatMessage mb = b.get(i);
            if (ma == mb) {
                continue;
            }
            if (ma == null || mb == null) {
                return false;
            }
            if (!safeEq(ma.id, mb.id)
                    || !safeEq(ma.role, mb.role)
                    || !safeEq(ma.status, mb.status)
                    || !safeEq(ma.errorCode, mb.errorCode)
                    || ma.streaming != mb.streaming
                    || safeLen(ma.text) != safeLen(mb.text)
                    || safeLen(ma.thinkingText) != safeLen(mb.thinkingText)
                    || !safeEq(ma.text, mb.text)
                    || !safeEq(ma.thinkingText, mb.thinkingText)) {
                return false;
            }
            int mediaSizeA = ma.media != null ? ma.media.size() : 0;
            int mediaSizeB = mb.media != null ? mb.media.size() : 0;
            if (mediaSizeA != mediaSizeB) {
                return false;
            }
            int toolsSizeA = ma.tools != null ? ma.tools.size() : 0;
            int toolsSizeB = mb.tools != null ? mb.tools.size() : 0;
            if (toolsSizeA != toolsSizeB) {
                return false;
            }
            for (int t = 0; t < toolsSizeA; t++) {
                Models.ToolItem ta = ma.tools.get(t);
                Models.ToolItem tb = mb.tools.get(t);
                if (ta == tb) {
                    continue;
                }
                if (ta == null || tb == null) {
                    return false;
                }
                if (!safeEq(ta.blockId, tb.blockId)
                        || !safeEq(ta.toolName, tb.toolName)
                        || ta.running != tb.running
                        || ta.isError != tb.isError
                        || safeLen(ta.output) != safeLen(tb.output)
                        || safeLen(ta.preview) != safeLen(tb.preview)) {
                    return false;
                }
            }
            if (!isPermissionEquivalent(ma.permission, mb.permission)) {
                return false;
            }
        }
        return true;
    }

    private static boolean isPermissionEquivalent(Models.PermissionRequestItem a, Models.PermissionRequestItem b) {
        if (a == b) {
            return true;
        }
        if (a == null || b == null) {
            return false;
        }
        int ansSizeA = a.selectedAnswers != null ? a.selectedAnswers.size() : 0;
        int ansSizeB = b.selectedAnswers != null ? b.selectedAnswers.size() : 0;
        return safeEq(a.requestId, b.requestId)
                && safeEq(a.toolName, b.toolName)
                && safeEq(a.inputPreview, b.inputPreview)
                && safeEq(a.computerReason, b.computerReason)
                && a.expiresAt == b.expiresAt
                && a.approvalInvalid == b.approvalInvalid
                && a.settled == b.settled
                && a.serverSettled == b.serverSettled
                && safeEq(a.behavior, b.behavior)
                && safeEq(a.settledReason, b.settledReason)
                && ansSizeA == ansSizeB;
    }

    private static boolean safeEq(String x, String y) {
        String sx = x != null ? x : "";
        String sy = y != null ? y : "";
        return sx.equals(sy);
    }

    private static int safeLen(String x) {
        return x != null ? x.length() : 0;
    }

    private void hydrateRunningSessionFromServer(final String sessionId, final long seq) {
        api.fetchLiveUnitsDetail(sessionId, new ClarvyApiClient.Callback<Models.LiveUnitsResult>() {
            @Override
            public void onSuccess(Models.LiveUnitsResult live) {
                if (live == null) {
                    return;
                }
                if (seq != sessionLoadSeq || !activeSessionId.equals(sessionId)) {
                    return;
                }
                if ((live.messages != null && !live.messages.isEmpty()) || live.openDispatch) {
                    stream.hydrateLiveUnits(sessionId, live);
                    List<Models.ChatMessage> hydrated = stream.getSessionMessagesSnapshot(sessionId);
                    if (hydrated != null && !hydrated.isEmpty() && chatScreen != null) {
                        chatScreen.setMessages(hydrated, stream.isStreaming(sessionId));
                    }
                    updateMenuRunningDot();
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {}
        });
    }

    private void openValidatedUrl(String rawUrl) {
        if (rawUrl == null) {
            return;
        }
        String url = rawUrl.trim();
        if (url.isEmpty()) {
            return;
        }
        if (url.startsWith("/")) {
            openExploreRoute(url, "网页版从简");
            return;
        }
        Uri uri;
        try {
            uri = Uri.parse(url);
        } catch (Exception e) {
            return;
        }
        String scheme = uri != null ? uri.getScheme() : null;
        if ("http".equalsIgnoreCase(scheme)
                || "https".equalsIgnoreCase(scheme)
                || "mailto".equalsIgnoreCase(scheme)) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (Exception ignored) {
                Toast.makeText(this, "无法打开此链接", Toast.LENGTH_SHORT).show();
            }
        } else {
            Toast.makeText(this, "已拦截不安全的链接协议", Toast.LENGTH_SHORT).show();
        }
    }

    private void handleRegenerateMessage(Models.ChatMessage assistantMsg) {
        if (assistantMsg != null && !TurnPresentation.canRegenerate(assistantMsg)) return;
        if (activeSessionId == null || activeSessionId.isEmpty() || stream.isStreaming(activeSessionId)) {
            return;
        }
        if (chatScreen == null) {
            return;
        }
        List<Models.ChatMessage> snap = chatScreen.getMessagesSnapshot();
        if (snap.isEmpty()) {
            return;
        }
        int targetIdx = snap.size() - 1;
        if (assistantMsg != null) {
            for (int i = snap.size() - 1; i >= 0; i--) {
                Models.ChatMessage m = snap.get(i);
                if ((assistantMsg.localKey != null && !assistantMsg.localKey.isEmpty() && assistantMsg.localKey.equals(m.localKey))
                        || (assistantMsg.id != null && !assistantMsg.id.isEmpty() && assistantMsg.id.equals(m.id))) {
                    targetIdx = i;
                    break;
                }
            }
        }
        Models.ChatMessage prevUser = null;
        for (int i = targetIdx; i >= 0; i--) {
            Models.ChatMessage m = snap.get(i);
            if ("user".equals(m.role)) {
                prevUser = m;
                break;
            }
        }
        if (prevUser == null || TurnPresentation.callback(prevUser)) {
            return;
        }
        String text = prevUser.text == null ? "" : prevUser.text;
        List<Models.MediaAttachment> media = prevUser.media != null
                ? new ArrayList<Models.MediaAttachment>(prevUser.media)
                : new ArrayList<Models.MediaAttachment>();
        if (text.trim().isEmpty() && media.isEmpty()) {
            return;
        }
        handleSendMessage(text, media);
    }

    private void handleRetryUserMessage(Models.ChatMessage failedUserMsg) {
        if (failedUserMsg == null || activeSessionId == null || activeSessionId.isEmpty()) {
            return;
        }
        if (stream.isStreaming(activeSessionId)) {
            return;
        }
        if (TurnPresentation.callback(failedUserMsg)) return;
        if (TurnPresentation.waitWindowOpen(failedUserMsg, System.currentTimeMillis())) {
            Toast.makeText(this, "对话仍在整理，请稍后再试", Toast.LENGTH_SHORT).show();
            return;
        }
        stream.retryUserMessage(activeSessionId, failedUserMsg,
                store.getSelectedModelId(), store.getSelectedEffort());
    }

    private void handleSendMessage(final String text, final List<Models.MediaAttachment> attachments) {
        if (activeSessionId == null || activeSessionId.isEmpty()) {
            startFreshLocalSession();
        }
        final String targetSessionId = activeSessionId;
        final String agentId = resolveSessionAgentId(targetSessionId);
        final String modelId = store.getSelectedModelId();
        final String effort = store.getSelectedEffort();
        stream.setSessionAgentId(targetSessionId, agentId);

        if (!knownServerSessionIds.contains(targetSessionId)) {
            String initialTitle = buildAutoSessionTitle(text);
            knownServerSessionIds.add(targetSessionId);

            Models.SessionMeta localMeta = new Models.SessionMeta();
            localMeta.id = targetSessionId;
            localMeta.agentId = agentId;
            localMeta.title = initialTitle;
            localMeta.modelId = modelId;
            localMeta.updatedAt = System.currentTimeMillis();
            localMeta.lastAt = localMeta.updatedAt;
            sessions.add(0, localMeta);
            store.saveCachedSessions(sessions);
            if (drawer != null) {
                drawer.setData(sessions, projects, activeSessionId);
            }
            updateChatTopBarState();

            api.createSession(targetSessionId, agentId, initialTitle, modelId, "", new ClarvyApiClient.Callback<Boolean>() {
                @Override
                public void onSuccess(Boolean ok) {
                    stream.sendMessage(targetSessionId, text, modelId, effort, attachments);
                }

                @Override
                public void onError(int statusCode, String code, String message) {
                    stream.sendMessage(targetSessionId, text, modelId, effort, attachments);
                }
            });
            return;
        }

        stream.sendMessage(targetSessionId, text, modelId, effort, attachments);
    }

    private String resolveSessionAgentId(String sessionId) {
        if (sessionId != null && !sessionId.isEmpty()) {
            for (int i = 0; i < sessions.size(); i++) {
                Models.SessionMeta s = sessions.get(i);
                if (s != null && sessionId.equals(s.id) && s.agentId != null && !s.agentId.trim().isEmpty()) {
                    return s.agentId.trim();
                }
            }
        }
        return "main";
    }

    private String resolveSessionTitle(String sessionId) {
        if (sessionId != null && !sessionId.isEmpty()) {
            for (int i = 0; i < sessions.size(); i++) {
                Models.SessionMeta s = sessions.get(i);
                if (s != null && sessionId.equals(s.id) && s.title != null && !s.title.trim().isEmpty()) {
                    return s.title.trim();
                }
            }
        }
        return getString(R.string.app_name);
    }

    private void openOrDownloadMediaFile(final Models.MediaAttachment att, final String resolvedUrl) {
        if (resolvedUrl == null || resolvedUrl.trim().isEmpty()) {
            Toast.makeText(this, "文件链接不可用", Toast.LENGTH_SHORT).show();
            return;
        }
        String url = resolvedUrl.trim();
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            String base = store != null ? store.getBaseUrl() : ClarvyStore.DEFAULT_BASE_URL;
            url = base + (url.startsWith("/") ? url : ("/" + url));
        }
        try {
            Intent viewIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            viewIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(viewIntent);
        } catch (Exception e) {
            Toast.makeText(this, "无法打开该文件链接", Toast.LENGTH_SHORT).show();
        }
    }

    private String buildAutoSessionTitle(String text) {
        if (text == null || text.trim().isEmpty()) {
            return "新对话";
        }
        String singleLine = text.trim().replace('\n', ' ');
        return singleLine.length() > 28 ? singleLine.substring(0, 28) + "…" : singleLine;
    }

    private void removeSessionLocally(String sessionId) {
        knownServerSessionIds.remove(sessionId);
        for (int i = sessions.size() - 1; i >= 0; i--) {
            if (sessionId.equals(sessions.get(i).id)) {
                sessions.remove(i);
            }
        }
        store.saveCachedSessions(sessions);
        if (activeSessionId.equals(sessionId)) {
            if (!sessions.isEmpty()) {
                selectSession(sessions.get(0), true);
            } else {
                startFreshLocalSession();
            }
        }
        if (drawer != null) {
            drawer.setData(sessions, projects, activeSessionId);
        }
        updateChatTopBarState();
        updateMenuRunningDot();
    }

    private void openSystemCamera() {
        try {
            File dir = ClarvyShareProvider.getSharedDir(this);
            File photoFile = new File(dir, "camera_" + System.currentTimeMillis() + ".jpg");
            pendingCameraFile = photoFile;
            Uri photoUri = ClarvyShareProvider.getUriForFile(this, photoFile);
            Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            intent.putExtra(MediaStore.EXTRA_OUTPUT, photoUri);
            intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(intent, REQ_TAKE_PHOTO);
        } catch (Exception e) {
            pendingCameraFile = null;
            Toast.makeText(this, "无法打开相机，请检查设备相机应用", Toast.LENGTH_SHORT).show();
        }
    }

    private void openSystemImagePicker() {
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.setType("image/*");
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        try {
            startActivityForResult(Intent.createChooser(intent, "选择图片"), REQ_PICK_IMAGE);
        } catch (Exception e) {
            Toast.makeText(this, "无法打开相册", Toast.LENGTH_SHORT).show();
        }
    }

    private void openSystemFilePicker() {
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.setType("*/*");
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        try {
            startActivityForResult(Intent.createChooser(intent, "选择文件"), REQ_PICK_FILE);
        } catch (Exception e) {
            Toast.makeText(this, "无法打开文件选择器", Toast.LENGTH_SHORT).show();
        }
    }

    private boolean handleWebViewFileChooser(ValueCallback<Uri[]> callback,
                                             WebChromeClient.FileChooserParams params) {
        if (pendingWebFileCallback != null) {
            try {
                pendingWebFileCallback.onReceiveValue(null);
            } catch (Exception ignored) {
            }
            pendingWebFileCallback = null;
        }
        if (callback == null) {
            return false;
        }
        pendingWebFileCallback = callback;
        Intent intent = null;
        if (params != null && Build.VERSION.SDK_INT >= 21) {
            try {
                intent = params.createIntent();
            } catch (Exception ignored) {
                intent = null;
            }
        }
        if (intent == null) {
            intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
        }
        if (params != null && Build.VERSION.SDK_INT >= 21
                && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        try {
            startActivityForResult(intent, REQ_WEBVIEW_FILE_CHOOSER);
            return true;
        } catch (Exception firstErr) {
            try {
                Intent fallback = new Intent(Intent.ACTION_GET_CONTENT);
                fallback.addCategory(Intent.CATEGORY_OPENABLE);
                fallback.setType("*/*");
                if (params != null && Build.VERSION.SDK_INT >= 21
                        && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                    fallback.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                }
                startActivityForResult(Intent.createChooser(fallback, "选择文件"), REQ_WEBVIEW_FILE_CHOOSER);
                return true;
            } catch (Exception secondErr) {
                cancelPendingWebFileChooser();
                Toast.makeText(this, "无法打开文件选择器", Toast.LENGTH_SHORT).show();
                return false;
            }
        }
    }

    private void cancelPendingWebFileChooser() {
        if (pendingWebFileCallback != null) {
            ValueCallback<Uri[]> cb = pendingWebFileCallback;
            pendingWebFileCallback = null;
            try {
                cb.onReceiveValue(null);
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_WEBVIEW_FILE_CHOOSER) {
            ValueCallback<Uri[]> cb = pendingWebFileCallback;
            pendingWebFileCallback = null;
            if (cb != null) {
                Uri[] results = null;
                if (resultCode == RESULT_OK && data != null) {
                    ClipData clip = data.getClipData();
                    if (clip != null && clip.getItemCount() > 0) {
                        List<Uri> uris = new ArrayList<Uri>(clip.getItemCount());
                        for (int i = 0; i < clip.getItemCount(); i++) {
                            Uri u = clip.getItemAt(i).getUri();
                            if (u != null) {
                                uris.add(u);
                            }
                        }
                        if (!uris.isEmpty()) {
                            results = uris.toArray(new Uri[uris.size()]);
                        }
                    } else if (data.getData() != null) {
                        results = new Uri[] { data.getData() };
                    } else if (Build.VERSION.SDK_INT >= 21) {
                        results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
                    }
                }
                try {
                    cb.onReceiveValue(results);
                } catch (Exception ignored) {
                }
            }
            return;
        }
        if (requestCode == REQ_TAKE_PHOTO) {
            File captured = pendingCameraFile;
            pendingCameraFile = null;
            if (resultCode == RESULT_OK) {
                if (captured != null && captured.exists() && captured.length() > 0L) {
                    uploadLocalFile(captured, "image/jpeg");
                } else if (data != null && data.getExtras() != null) {
                    Object raw = data.getExtras().get("data");
                    if (raw instanceof Bitmap) {
                        uploadCapturedBitmap((Bitmap) raw);
                    }
                }
            } else if (captured != null && captured.exists()) {
                captured.delete();
            }
            return;
        }
        if ((requestCode == REQ_PICK_FILE || requestCode == REQ_PICK_IMAGE)
                && resultCode == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null && clip.getItemCount() > 0) {
                int maxPick = Math.min(clip.getItemCount(), 4);
                for (int i = 0; i < maxPick; i++) {
                    Uri u = clip.getItemAt(i).getUri();
                    if (u != null) {
                        uploadPickedFile(u);
                    }
                }
            } else {
                final Uri uri = data.getData();
                if (uri != null) {
                    uploadPickedFile(uri);
                }
            }
        }
    }

    private void uploadLocalFile(final File file, final String mime) {
        Toast.makeText(this, "正在上传照片…", Toast.LENGTH_SHORT).show();
        if (uploadExecutor.isShutdown()) {
            return;
        }
        uploadExecutor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    if (file == null || !file.isFile() || file.length() <= 0L) {
                        mainHandler.post(new Runnable() {
                            @Override
                            public void run() {
                                Toast.makeText(MainActivity.this, "读取照片失败", Toast.LENGTH_SHORT).show();
                            }
                        });
                        return;
                    }
                    if (file.length() > MAX_UPLOAD_BYTES) {
                        file.delete();
                        mainHandler.post(new Runnable() {
                            @Override
                            public void run() {
                                Toast.makeText(MainActivity.this, "照片超过 20MB 限制", Toast.LENGTH_SHORT).show();
                            }
                        });
                        return;
                    }
                    final String fname = file.getName();
                    api.uploadFileFromFile(file, fname, mime, new ClarvyApiClient.Callback<Models.MediaAttachment>() {
                        @Override
                        public void onSuccess(Models.MediaAttachment att) {
                            file.delete();
                            if (att != null && chatScreen != null) {
                                if (att.filename == null || att.filename.isEmpty()) {
                                    att.filename = fname;
                                }
                                chatScreen.addAttachment(att);
                                Toast.makeText(MainActivity.this, "已添加照片", Toast.LENGTH_SHORT).show();
                            }
                        }

                        @Override
                        public void onError(int statusCode, String code, String message) {
                            file.delete();
                            Toast.makeText(MainActivity.this,
                                    "上传失败：" + HumanCopy.friendlyError(statusCode, code, message),
                                    Toast.LENGTH_LONG).show();
                        }
                    });
                } catch (Exception e) {
                    if (file != null) {
                        file.delete();
                    }
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            Toast.makeText(MainActivity.this, "读取照片失败", Toast.LENGTH_SHORT).show();
                        }
                    });
                }
            }
        });
    }

    private void uploadCapturedBitmap(final Bitmap bitmap) {
        Toast.makeText(this, "正在上传照片…", Toast.LENGTH_SHORT).show();
        if (uploadExecutor.isShutdown()) {
            return;
        }
        uploadExecutor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    bitmap.compress(Bitmap.CompressFormat.JPEG, 92, out);
                    byte[] bytes = out.toByteArray();
                    final String fname = "camera_" + System.currentTimeMillis() + ".jpg";
                    api.uploadFile(fname, "image/jpeg", bytes, new ClarvyApiClient.Callback<Models.MediaAttachment>() {
                        @Override
                        public void onSuccess(Models.MediaAttachment att) {
                            if (att != null && chatScreen != null) {
                                if (att.filename == null || att.filename.isEmpty()) {
                                    att.filename = fname;
                                }
                                chatScreen.addAttachment(att);
                                Toast.makeText(MainActivity.this, "已添加照片", Toast.LENGTH_SHORT).show();
                            }
                        }

                        @Override
                        public void onError(int statusCode, String code, String message) {
                            Toast.makeText(MainActivity.this,
                                    "上传失败：" + HumanCopy.friendlyError(statusCode, code, message),
                                    Toast.LENGTH_LONG).show();
                        }
                    });
                } catch (Exception e) {
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            Toast.makeText(MainActivity.this, "处理照片失败", Toast.LENGTH_SHORT).show();
                        }
                    });
                }
            }
        });
    }

    private void uploadPickedFile(final Uri uri) {
        Toast.makeText(this, "正在上传附件…", Toast.LENGTH_SHORT).show();
        if (uploadExecutor.isShutdown()) {
            return;
        }
        uploadExecutor.execute(new Runnable() {
            @Override
            public void run() {
                File stagedFile = null;
                try {
                    ContentResolver cr = getContentResolver();
                    final String filename = resolveDisplayName(cr, uri);
                    String mime = cr.getType(uri);
                    if (mime == null || mime.trim().isEmpty()) {
                        mime = "application/octet-stream";
                    }
                    File sharedDir = ClarvyShareProvider.getSharedDir(MainActivity.this);
                    stagedFile = new File(sharedDir, "upload_" + System.currentTimeMillis() + "_" + UUID.randomUUID().toString().substring(0, 8) + ".tmp");
                    boolean copied = copyUriToFileBounded(cr, uri, stagedFile, MAX_UPLOAD_BYTES);
                    if (!copied) {
                        stagedFile.delete();
                        mainHandler.post(new Runnable() {
                            @Override
                            public void run() {
                                Toast.makeText(MainActivity.this, "文件超过 20MB 限制或无法读取", Toast.LENGTH_SHORT).show();
                            }
                        });
                        return;
                    }
                    final File fileToDelete = stagedFile;
                    final String finalMime = mime;
                    api.uploadFileFromFile(stagedFile, filename, finalMime, new ClarvyApiClient.Callback<Models.MediaAttachment>() {
                        @Override
                        public void onSuccess(Models.MediaAttachment att) {
                            fileToDelete.delete();
                            if (att != null && chatScreen != null) {
                                if (att.filename == null || att.filename.isEmpty()) {
                                    att.filename = filename;
                                }
                                chatScreen.addAttachment(att);
                                Toast.makeText(MainActivity.this, "已添加：" + att.filename, Toast.LENGTH_SHORT).show();
                            }
                        }

                        @Override
                        public void onError(int statusCode, String code, String message) {
                            fileToDelete.delete();
                            Toast.makeText(MainActivity.this,
                                    "上传失败：" + HumanCopy.friendlyError(statusCode, code, message),
                                    Toast.LENGTH_LONG).show();
                        }
                    });
                } catch (final Exception e) {
                    if (stagedFile != null) {
                        stagedFile.delete();
                    }
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            Toast.makeText(MainActivity.this, "读取文件失败", Toast.LENGTH_SHORT).show();
                        }
                    });
                }
            }
        });
    }

    private static boolean copyUriToFileBounded(ContentResolver cr, Uri uri, File dst, int maxBytes) {
        InputStream in = null;
        FileOutputStream fos = null;
        boolean ok = false;
        try {
            in = cr.openInputStream(uri);
            if (in == null) {
                return false;
            }
            fos = new FileOutputStream(dst);
            byte[] buf = new byte[16384];
            int total = 0;
            int n;
            while ((n = in.read(buf)) != -1) {
                total += n;
                if (total > maxBytes) {
                    return false;
                }
                fos.write(buf, 0, n);
            }
            fos.flush();
            ok = total > 0;
            return ok;
        } catch (Exception e) {
            return false;
        } finally {
            if (fos != null) {
                try {
                    fos.close();
                } catch (Exception ignored) {
                }
            }
            if (in != null) {
                try {
                    in.close();
                } catch (Exception ignored) {
                }
            }
            if (!ok && dst != null && dst.exists()) {
                dst.delete();
            }
        }
    }

    private String resolveDisplayName(ContentResolver cr, Uri uri) {
        Cursor cursor = null;
        try {
            cursor = cr.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String name = cursor.getString(idx);
                    if (name != null && !name.trim().isEmpty()) {
                        return name.trim();
                    }
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (cursor != null) {
                cursor.close();
            }
        }
        String last = uri.getLastPathSegment();
        return (last != null && !last.trim().isEmpty()) ? last.trim() : "attachment.bin";
    }

    /**
     * Java 8 & API 24 safe stream reader (never uses InputStream.readAllBytes).
     */
    private byte[] readUriBytesJava8(ContentResolver cr, Uri uri, int maxBytes) throws Exception {
        InputStream in = cr.openInputStream(uri);
        if (in == null) {
            return null;
        }
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            int read;
            while ((read = in.read(buf)) != -1) {
                total += read;
                if (total > maxBytes) {
                    return null;
                }
                out.write(buf, 0, read);
            }
            return out.toByteArray();
        } finally {
            try {
                in.close();
            } catch (Exception ignored) {
            }
        }
    }

    private void handleLoggedOut() {
        sessionLoadSeq++;
        sessionSearchSeq++;
        cancelOfflineBannerDebounce();
        showOfflineBanner = false;
        updateOfflineBannerVisibility();
        cancelPendingWebFileChooser();
        stream.resetAll();
        store.clearAuth();
        store.clearCaches();
        api.clearSignedMediaCache();
        try {
            CookieManager cm = CookieManager.getInstance();
            cm.removeAllCookies(null);
            cm.flush();
        } catch (Exception ignored) {
        }
        if (authImageLoader != null) {
            authImageLoader.clearCache();
        }
        if (chatScreen != null) {
            chatScreen.clearTransientCaches();
            chatScreen.setMessages(new ArrayList<Models.ChatMessage>(), false);
        }
        sessions.clear();
        projects.clear();
        knownServerSessionIds.clear();
        streamingSessionIds.clear();
        sessionsNextCursor = 0L;
        sessionsHasMore = false;
        sessionsLoadingMore = false;
        activeSessionId = "";
        pendingApprovalCount = 0;
        showLoginView();
    }

    private void teardownWorkspaceViews() {
        cancelPendingWebFileChooser();
        if (drawer != null) {
            drawer.destroy();
            drawer = null;
        }
        if (workbenchScreen != null) {
            workbenchScreen.destroyWebView();
            workbenchScreen = null;
        }
        if (chatScreen != null) {
            chatScreen.shutdown();
            chatScreen = null;
        }
        if (settingsScreen != null) {
            settingsScreen.shutdown();
            settingsScreen = null;
        }
        tasksScreen = null;
        workspaceRoot = null;
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (drawer != null) {
            drawer.setAnimationsPaused(true);
        }
        if (store != null && chatScreen != null && activeSessionId != null && !activeSessionId.isEmpty()) {
            List<Models.ChatMessage> snap = chatScreen.getMessagesSnapshot();
            if (!snap.isEmpty()) {
                store.saveCachedMessagesAsync(activeSessionId, snap, true);
            }
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (drawer != null && drawer.isOpen()) {
            drawer.close();
            return;
        }
        if (activePage == PAGE_EXPLORE) {
            if (workbenchScreen != null && workbenchScreen.handleBack()) {
                return;
            }
            navigateToPage(PAGE_CHAT);
            return;
        }
        if (workspaceRoot != null && activePage != PAGE_CHAT) {
            navigateToPage(PAGE_CHAT);
            return;
        }
        if (workspaceRoot != null && activePage == PAGE_CHAT) {
            if (keyboardVisible && chatScreen != null) {
                chatScreen.hideKeyboard();
                return;
            }
            long now = System.currentTimeMillis();
            if (now - lastBackPressMs > 2000L) {
                lastBackPressMs = now;
                Toast.makeText(this, "再按一次退出从简", Toast.LENGTH_SHORT).show();
                return;
            }
        }
        super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        unregisterNetworkCallbackSafe();
        cancelPendingWebFileChooser();
        mainHandler.removeCallbacksAndMessages(null);
        uploadExecutor.shutdownNow();
        if (stream != null) {
            stream.shutdown();
        }
        teardownWorkspaceViews();
        if (authImageLoader != null) {
            authImageLoader.shutdown();
        }
        if (api != null) {
            api.shutdown();
        }
        if (store != null) {
            store.shutdown();
        }
        ClarvyWebSocket.shutdownSharedPool();
        super.onDestroy();
    }

    private interface ImeProgressCallback {
        void onImeProgress(int top, int navBottom, int imeBottom);
    }

    private static final class Api30InsetsHelper {
        static int[] extractInsets(WindowInsets insets) {
            Insets status = insets.getInsets(WindowInsets.Type.statusBars());
            Insets cutout = insets.getInsets(WindowInsets.Type.displayCutout());
            Insets nav = insets.getInsets(WindowInsets.Type.navigationBars());
            Insets ime = insets.getInsets(WindowInsets.Type.ime());
            int top = Math.max(status.top, cutout.top);
            return new int[] { top, nav.bottom, ime.bottom };
        }

        static WindowInsets consumed() {
            return WindowInsets.CONSUMED;
        }

        static void installImeAnimationCallback(View target, final ImeProgressCallback callback) {
            target.setWindowInsetsAnimationCallback(new WindowInsetsAnimation.Callback(
                    WindowInsetsAnimation.Callback.DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
                @Override
                public WindowInsets onProgress(WindowInsets insets, List<WindowInsetsAnimation> runningAnimations) {
                    int[] vals = extractInsets(insets);
                    callback.onImeProgress(vals[0], vals[1], vals[2]);
                    return insets;
                }
            });
        }
    }
}
